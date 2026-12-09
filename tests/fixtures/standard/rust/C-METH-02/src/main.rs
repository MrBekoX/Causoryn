struct Counter(u32);
impl Counter { fn bump(&mut self) { println!("BIND crate::Counter::bump"); self.0 += 1; } }
fn probe() { println!("CALLER crate::probe"); let mut c = Counter(0); c.bump(); }
fn main() { probe(); }
