use super::a::f;
use crate::a::g;
pub fn run() { f(); g(); println!("IMPORT src/b.rs -> {}", super::a::whoami()); }
pub fn whoami() -> &'static str { file!() }
