struct A; struct B;
impl A { fn m(&self) { println!("BIND crate::A::m"); } }
impl B { fn m(&self) { println!("BIND crate::B::m"); } }
fn probe() { println!("CALLER crate::probe"); A.m(); }
fn main() { probe(); println!("CALLER -"); B.m(); }
