#[cfg(unix)]
fn pick() { println!("BIND crate::pick"); }
#[cfg(not(unix))]
fn pick() { println!("BIND crate::pick"); }
fn probe() { println!("CALLER crate::probe"); pick(); }
fn main() { probe(); }
