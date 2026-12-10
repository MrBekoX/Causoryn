struct S;
type A = S;
fn helper() { println!("BIND crate::helper"); }
impl A { fn go(&self) { println!("CALLER crate::A::go"); helper(); } }
fn main() { S.go(); }
