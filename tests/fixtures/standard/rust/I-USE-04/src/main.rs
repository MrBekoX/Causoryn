mod a;
use crate::a::{f, g};
use crate::a as aa;
fn main() { f(); g(); println!("IMPORT src/main.rs -> {}", aa::whoami()); }
