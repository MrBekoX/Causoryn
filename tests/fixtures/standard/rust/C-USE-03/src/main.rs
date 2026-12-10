mod a { pub fn f() { println!("BIND crate::a::f"); } }
mod d { pub fn g() { println!("BIND crate::d::g"); } }
use a::f as g;
fn probe() { println!("CALLER crate::probe"); g(); }
fn main() { probe(); println!("CALLER -"); d::g(); }
