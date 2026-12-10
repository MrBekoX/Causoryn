mod a;
mod b;
use crate::a::f;
fn main() { f(); println!("IMPORT src/main.rs -> {}", a::whoami()); println!("IMPORT src/main.rs -> {}", b::whoami()); println!("IMPORT src/a.rs -> {}", b::whoami()); }
