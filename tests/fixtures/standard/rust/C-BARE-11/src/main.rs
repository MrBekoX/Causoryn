const fn a() -> u8 { 1 }
unsafe fn b() { println!("BIND crate::b"); }
extern "C" fn c() { println!("BIND crate::c"); }
pub(crate) fn d() { println!("BIND crate::d"); }
fn probe() { println!("CALLER crate::probe"); let _ = a(); unsafe { b() }; c(); d(); println!("BIND crate::a"); }
fn main() { probe(); }
