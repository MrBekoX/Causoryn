mod base;
use base::A;
trait B: A {}
fn use_b<T: B>() { fn need<U: base::A>() {} need::<T>(); }
fn main() {}
