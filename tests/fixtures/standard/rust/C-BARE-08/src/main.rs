fn helper<T: Default>() -> T { println!("BIND crate::helper"); T::default() }
fn probe() { println!("CALLER crate::probe"); let _x = helper::<u8>(); }
fn main() { probe(); }
