mod a;
use crate::a::f;
fn main() { f(); println!("IMPORT src/main.rs -> {}", a::whoami()); }
