fn compute() { println!("BIND crate::compute"); }
fn fast() { println!("BIND crate::fast"); }
fn probe() {
    println!("CALLER crate::probe");
    let compute: fn() = fast;
    compute();
}
fn main() { probe(); }
