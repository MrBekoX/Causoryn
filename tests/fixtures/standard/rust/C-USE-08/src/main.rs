struct A; struct B;
impl A { fn new() -> A { println!("BIND crate::A::new"); A } }
impl B { fn new() -> B { println!("BIND crate::B::new"); B } }
fn probe() { println!("CALLER crate::probe"); let _a = A::new(); }
fn main() { probe(); println!("CALLER -"); let _b = B::new(); }
