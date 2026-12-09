mod x;
use crate::x::inner::f;
fn main() { f(); println!("IMPORT src/main.rs -> {}", x::whoami()); }
