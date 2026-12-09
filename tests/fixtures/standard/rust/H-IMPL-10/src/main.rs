trait Tr {}
macro_rules! imp { ($t:ty) => { impl Tr for $t {} }; }
struct S;
imp!(S);
fn need<T: Tr>() {}
fn main() { need::<S>(); }
