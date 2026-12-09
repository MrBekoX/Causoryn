trait Tr {}
mod a { pub struct Shape; }
mod b {
    pub struct Shape;
    impl super::Tr for Shape {}
}
fn need<T: Tr>() {}
fn main() { need::<b::Shape>(); }
#[cfg(neg)]
fn neg() { need::<a::Shape>(); }
