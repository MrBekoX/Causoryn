mod a;
mod b;
fn main() { b::run(); println!("IMPORT src/main.rs -> {}", a::whoami()); println!("IMPORT src/main.rs -> {}", b::whoami()); }
