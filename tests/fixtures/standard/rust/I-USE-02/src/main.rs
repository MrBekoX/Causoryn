mod a;
mod b;
use self::a::f;
use b::g;
fn main() { f(); g(); println!("IMPORT src/main.rs -> {}", a::whoami()); println!("IMPORT src/main.rs -> {}", b::whoami()); }
