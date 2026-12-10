mod a { pub struct Shape; }
mod b { pub trait Tr {} }
use a::Shape as Sh;
use b::Tr as Tr2;
impl Tr2 for Sh {}
fn need<T: b::Tr>() {}
fn main() { need::<a::Shape>(); }
