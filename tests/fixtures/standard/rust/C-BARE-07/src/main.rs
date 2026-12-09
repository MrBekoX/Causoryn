trait T { fn go(&self) { println!("CALLER crate::T::go"); helper(); } }
struct S;
impl T for S {}
fn helper() { println!("BIND crate::helper"); }
fn main() { S.go(); }
