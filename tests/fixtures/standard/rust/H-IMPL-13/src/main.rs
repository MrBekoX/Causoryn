trait Tr {}
struct S;
#[cfg(feature = "extra")]
impl Tr for S {}
fn need<T: Tr>() {}
#[cfg(neg)]
fn neg() { need::<S>(); }
fn main() {}
