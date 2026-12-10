fn helper() -> i32 { println!("BIND crate::helper"); 1 }
fn probe() { println!("CALLER crate::probe"); assert_eq!(helper(), 1); assert!(helper() > 0, "msg {}", 1); }
fn main() { probe(); }
