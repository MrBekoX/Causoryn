#[cfg(unix)]
mod platform { pub fn name() { println!("BIND crate::platform::name"); } }
#[cfg(not(unix))]
mod platform { pub fn name() { println!("BIND crate::platform::name"); } }
fn probe() { println!("CALLER crate::probe"); platform::name(); }
fn main() { probe(); }
