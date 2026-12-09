trait Tr {}
#[cfg(unix)]
struct S;
#[cfg(not(unix))]
struct S(u8);
impl Tr for S {}
fn need<T: Tr>() {}
fn main() { need::<S>(); }
