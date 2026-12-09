trait A {}
trait B: A {}
fn use_b<T: B>() { fn need_a<U: A>() {} need_a::<T>(); }
fn main() {}
