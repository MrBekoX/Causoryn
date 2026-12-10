trait Conv<X> {}
struct W<T>(T);
impl<T> Conv<u8> for W<T> {}
fn need<T: Conv<u8>>() {}
fn main() { need::<W<i32>>(); }
