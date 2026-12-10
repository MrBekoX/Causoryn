mod shapes;
use crate::shapes::Shape::Circle;
fn main() { let _c = Circle(1); println!("IMPORT src/main.rs -> {}", shapes::whoami()); }
