mod inner {
    pub fn helper() { println!("BIND crate::inner::helper"); }
    pub fn probe() { println!("CALLER crate::inner::probe"); helper(); }
}
fn helper() { println!("BIND crate::helper"); }
fn main() { inner::probe(); println!("CALLER -"); helper(); }
