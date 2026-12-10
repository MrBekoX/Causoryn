mod x;
fn main() { println!("IMPORT src/main.rs -> {}", x::whoami()); println!("IMPORT src/x.rs -> {}", x::y::whoami()); }
