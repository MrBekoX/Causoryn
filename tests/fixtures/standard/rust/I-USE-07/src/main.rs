mod a;
mod m {
    use crate::a::f;
    pub fn run() { f(); }
}
fn main() { m::run(); println!("IMPORT src/main.rs -> {}", a::whoami()); }
