trait A<X> {}
mod a { pub trait A {} }
use a::A as Base;
trait B: A<u8> {}
trait C: Base {}
fn use_b<T: B>() { fn need<U: A<u8>>() {} need::<T>(); }
fn use_c<T: C>() { fn need<U: a::A>() {} need::<T>(); }
fn main() {}
