use std::fmt;
trait Tr {}
impl<T: fmt::Display> Tr for T {}
struct S;
impl fmt::Display for S { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { write!(f, "s") } }
fn need<T: Tr>() {}
fn main() { need::<S>(); }
