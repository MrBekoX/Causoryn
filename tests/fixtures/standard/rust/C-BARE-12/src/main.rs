mod util { pub fn helper() { println!("BIND crate::util::helper"); } }
use util::*;
fn helper() { println!("BIND crate::helper"); }
fn probe() { println!("CALLER crate::probe"); helper(); }
fn main() { probe(); }
