mod a { pub fn f() { println!("BIND crate::a::f"); } }
mod b { pub mod a { pub fn f() { println!("BIND crate::b::a::f"); } } pub fn probe() { println!("CALLER crate::b::probe"); a::f(); } }
fn main() { b::probe(); println!("CALLER -"); a::f(); }
