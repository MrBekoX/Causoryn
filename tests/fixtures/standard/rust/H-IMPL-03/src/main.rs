mod a { pub trait Tr {} }
mod b { pub trait Tr {} }
struct S;
impl a::Tr for S {}
fn need_a<T: a::Tr>() {}
fn main() { need_a::<S>(); }
#[cfg(neg)]
fn need_b<T: b::Tr>() {}
#[cfg(neg)]
fn neg() { need_b::<S>(); }
