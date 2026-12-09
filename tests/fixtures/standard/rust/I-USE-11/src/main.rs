mod a { pub mod util; }
mod b { pub mod util; }
mod c;
fn main() { c::run(); println!("IMPORT src/main.rs -> {}", a::util::whoami()); println!("IMPORT src/main.rs -> {}", b::util::whoami()); println!("IMPORT src/main.rs -> {}", c::whoami()); println!("IMPORT src/c.rs -> {}", a::util::whoami()); }
