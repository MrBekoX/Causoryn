trait Tr {}
trait Marker {}
struct T;
struct U;
impl Marker for U {}
impl<T: Marker> Tr for T {}
fn need<X: Tr>() {}
fn main() { need::<U>(); }
#[cfg(neg)]
fn neg() { need::<T>(); }
