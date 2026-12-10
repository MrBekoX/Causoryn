trait Tr {}
struct S;
fn setup() { impl Tr for S {} }
fn need<T: Tr>() {}
fn main() { setup(); need::<S>(); }
