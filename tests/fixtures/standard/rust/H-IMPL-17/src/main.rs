trait Tr {}
struct S;
impl Tr for &S {}
impl Tr for Box<S> {}
fn need<T: Tr>() {}
fn main() { need::<&S>(); need::<Box<S>>(); }
#[cfg(neg)]
fn neg() { need::<S>(); }
