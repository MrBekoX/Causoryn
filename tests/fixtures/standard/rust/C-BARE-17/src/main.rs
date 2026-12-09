mod m {
    pub struct S;
    pub fn helper() { println!("BIND crate::m::helper"); }
    impl S { pub fn go(&self) { println!("CALLER crate::m::S::go"); helper(); } }
}
fn helper() { println!("BIND crate::helper"); }
fn main() { m::S.go(); println!("CALLER -"); helper(); }
