trait Default {}
trait B: Default {}
fn use_b<T: B>() { fn need<U: Default>() {} need::<T>(); }
fn main() {}
