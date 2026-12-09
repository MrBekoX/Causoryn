mod traits;
use traits::Tr;
struct S;
impl Tr for S {}
fn need<T: traits::Tr>() {}
fn main() { need::<S>(); }
