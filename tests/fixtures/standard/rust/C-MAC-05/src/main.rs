fn compute() -> i32 { println!("BIND crate::compute"); 42 }
fn probe() { println!("CALLER crate::probe"); let v = vec![compute()]; let _s = format!("{:?}", v); }
fn main() { probe(); }
