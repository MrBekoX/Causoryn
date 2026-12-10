mod shapes { pub struct Circle; }
mod inner { pub trait Tr {} }
mod api { pub use super::inner::Tr; }
use shapes::*;
impl api::Tr for Circle {}
fn need<T: inner::Tr>() {}
fn main() { need::<shapes::Circle>(); }
