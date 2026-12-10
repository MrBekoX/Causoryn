#[path = "other.rs"]
mod x;
fn main() { println!("IMPORT src/main.rs -> {}", x::whoami()); }
