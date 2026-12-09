mod a { pub trait Tr {} }
mod b { pub trait Tr {} }
trait C: b::Tr {}
fn use_c<T: C>() { fn need_b<U: b::Tr>() {} need_b::<T>(); }
#[cfg(neg)]
fn use_c_neg<T: C>() { fn need_a<U: a::Tr>() {} need_a::<T>(); }
fn main() {}
