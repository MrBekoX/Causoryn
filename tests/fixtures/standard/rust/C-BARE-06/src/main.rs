struct S;
fn run() { println!("BIND crate::run"); }
impl S {
    fn run(&self) { println!("CALLER crate::S::run"); run(); }
}
fn main() { S.run(); }
