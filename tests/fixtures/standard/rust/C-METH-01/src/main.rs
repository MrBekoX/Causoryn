struct Stack(Vec<i32>);
impl Stack { fn push(&mut self, x: i32) { println!("BIND crate::Stack::push"); self.0.push(x); } }
fn probe() {
    println!("CALLER crate::probe");
    let mut v = Vec::new();
    v.push(1);
    println!("BIND NONE");
}
fn main() { probe(); println!("CALLER -"); let mut s = Stack(vec![]); s.push(2); }
