trait Tr {}
trait Tr2 {}
mod m {
    pub struct S;
    impl super::Tr for S {}
    impl crate::Tr2 for S {}
}
fn need<T: Tr + Tr2>() {}
fn main() { need::<m::S>(); }
