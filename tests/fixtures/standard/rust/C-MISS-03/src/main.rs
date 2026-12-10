trait Ext { fn go(&self); }
fn helper() { println!("BIND crate::helper"); }
impl Ext for Vec<i32> { fn go(&self) { println!("CALLER crate::Vec::go"); helper(); } }
fn main() { vec![1].go(); }
