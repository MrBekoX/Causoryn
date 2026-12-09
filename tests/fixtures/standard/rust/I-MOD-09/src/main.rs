#[path = "sub/z.rs"]
mod z;
fn main() { println!("IMPORT src/main.rs -> {}", z::whoami()); println!("IMPORT src/sub/z.rs -> {}", z::w::whoami()); }
