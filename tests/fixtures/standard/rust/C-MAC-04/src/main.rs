fn compute() -> i32 { println!("BIND crate::compute"); 42 }
fn probe() { println!("CALLER crate::probe"); println!("{}", compute()); }
fn main() { probe(); }
