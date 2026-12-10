fn countdown(n: u32) { if n == 0 { return; } println!("CALLER crate::countdown"); println!("BIND crate::countdown"); countdown(n - 1); }
fn main() { countdown(1); }
