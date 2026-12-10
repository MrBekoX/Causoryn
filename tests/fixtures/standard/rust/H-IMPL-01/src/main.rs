trait Tr {}
struct S;
impl Tr for S {}
fn need<T: Tr>() {}
fn main() { need::<S>(); }
