fn callback() { println!("BIND crate::callback"); }
fn probe(callback: impl Fn()) {
    println!("CALLER crate::probe");
    callback();
}
fn main() { probe(|| println!("BIND crate::main::<closure arg>")); }
