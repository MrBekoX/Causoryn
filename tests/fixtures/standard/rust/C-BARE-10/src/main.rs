fn r#try() { println!("BIND crate::try"); }
fn probe() { println!("CALLER crate::probe"); r#try(); }
fn main() { probe(); }
