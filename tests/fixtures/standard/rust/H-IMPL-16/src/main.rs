trait Tr {}
struct S;
type Alias = S;
impl Tr for Alias {}
fn need<T: Tr>() {}
fn main() { need::<S>(); }
