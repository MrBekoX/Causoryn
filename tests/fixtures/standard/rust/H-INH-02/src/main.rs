trait A {}
mod b { pub trait B {} }
trait C: A + b::B + Send {}
fn use_c<T: C>() { fn need_a<U: A>() {} fn need_b<U: b::B>() {} need_a::<T>(); need_b::<T>(); }
fn main() {}
