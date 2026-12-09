fn helper() { println!("BIND crate::bin::tool::helper@src/bin/tool.rs"); }
fn probe() { println!("CALLER crate::bin::tool::probe@src/bin/tool.rs"); helper(); }
fn main() { probe(); }
