trait A {}
#[cfg(feature = "x")]
trait B: A {}
#[cfg(neg)]
fn neg<T: B>() {}
fn main() {}
