struct S;
fn log() { println!("BIND crate::log"); }
impl S {
    fn go(&self) {
        println!("CALLER crate::S::go");
        let log = || println!("BIND crate::S::go::<closure log>");
        log();
    }
}
fn main() { S.go(); }
