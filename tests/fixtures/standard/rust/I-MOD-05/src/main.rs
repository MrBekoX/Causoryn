mod a { pub mod b; }
fn main() { println!("IMPORT src/main.rs -> {}", a::b::whoami()); }
