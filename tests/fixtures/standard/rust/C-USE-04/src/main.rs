mod a { pub fn f() { println!("BIND crate::a::f"); } }
use a::*;
fn probe() { println!("CALLER crate::probe"); f(); }
fn main() { probe(); }
