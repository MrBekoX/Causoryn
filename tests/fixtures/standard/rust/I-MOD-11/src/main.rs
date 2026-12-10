#[cfg(unix)]
#[path = "sys_unix.rs"]
mod sys;
#[cfg(windows)]
#[path = "sys_win.rs"]
mod sys;
use sys::whoami;
fn main() { println!("IMPORT src/main.rs -> {}", whoami()); }
