mod x;
fn helper() { println!("BIND crate::helper"); }
fn main() { x::probe(); println!("CALLER -"); helper(); }
