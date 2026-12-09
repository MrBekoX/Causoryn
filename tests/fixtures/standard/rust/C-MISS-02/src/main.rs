use std::fmt::Display;
trait Describe { fn describe(&self) -> String; }
fn helper() { println!("BIND crate::helper"); }
impl<T: Display> Describe for T {
    fn describe(&self) -> String { println!("CALLER crate::T::describe"); helper(); self.to_string() }
}
fn main() { 5.describe(); }
