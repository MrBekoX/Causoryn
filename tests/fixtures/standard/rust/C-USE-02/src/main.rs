mod a { pub fn f() { println!("BIND crate::a::f"); } }
use a::f as g;
fn probe() { println!("CALLER crate::probe"); g(); }
fn main() { probe(); }
