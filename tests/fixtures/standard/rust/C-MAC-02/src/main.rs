mod other { pub fn helper() { println!("BIND crate::other::helper"); } }
macro_rules! make { ($n:ident) => { fn $n() { println!("BIND crate::helper"); } }; }
make!(helper);
fn probe() { println!("CALLER crate::probe"); helper(); }
fn main() { probe(); println!("CALLER -"); other::helper(); }
