fn helper() { println!("BIND crate::helper@src/main.rs"); }
fn probe() { println!("CALLER crate::probe@src/main.rs"); helper(); }
fn main() { probe(); }
