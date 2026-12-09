fn helper() { println!("BIND crate::helper"); }
fn outer() {
    fn inner() { println!("CALLER crate::outer::inner"); helper(); }
    inner();
}
fn main() { outer(); }
