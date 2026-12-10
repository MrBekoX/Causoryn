trait Tr { fn m(&self); }
struct S; struct T;
impl Tr for S { fn m(&self) { println!("BIND crate::S::m"); } }
impl Tr for T { fn m(&self) { println!("BIND crate::T::m"); } }
fn probe() { println!("CALLER crate::probe"); <S as Tr>::m(&S); }
fn main() { probe(); println!("CALLER -"); T.m(); }
