fn helper() -> i32 { println!("BIND crate::helper"); 1 }
fn probe(n: i32) -> i32 {
    println!("CALLER crate::probe");
    let v: Vec<i32> = (0..1).map(|_| helper()).collect();
    match n { 0 => v[0], _ => if n > 1 { helper() } else { 0 } }
}
fn main() { probe(0); }
