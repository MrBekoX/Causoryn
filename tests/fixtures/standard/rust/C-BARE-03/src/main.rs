mod a {
    pub fn f() { println!("BIND crate::a::f"); }
    pub fn probe() { println!("CALLER crate::a::probe"); f(); }
}
mod b {
    pub fn f() { println!("BIND crate::b::f"); }
    pub fn probe() { println!("CALLER crate::b::probe"); f(); }
}
fn main() { a::probe(); b::probe(); }
