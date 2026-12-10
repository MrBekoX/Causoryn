#![allow(unused, dead_code, unused_must_use, unreachable_code, unused_variables)]
fn trace() -> u32 { 1 }
fn sys() -> u32 { 1 }
fn check() -> bool { true }
fn tune() -> u32 { 1 }
fn pick() -> u32 { 1 }
struct Conn;
impl Conn {
    #[cfg(unix)]
    fn open(&self) -> u32 {
        #[cfg(feature = "a")]
        let _t = trace();
        sys()
    }
    #[cfg(not(unix))]
    fn open(&self) -> u32 {
        let _t = trace();
        sys()
    }
}
#[cfg(unix)]
fn mode(n: u32) -> u32 {
    match n {
        #[cfg(feature = "b")]
        0 => pick(),
        _ => sys(),
    }
}
#[cfg(not(unix))]
fn mode(n: u32) -> u32 {
    match n {
        0 => pick(),
        _ => sys(),
    }
}
#[cfg(unix)]
fn verify() -> u32 {
    #[cfg(feature = "a")]
    debug_assert!(check());
    #[cfg(feature = "b")]
    tune();
    sys()
}
#[cfg(not(unix))]
fn verify() -> u32 {
    debug_assert!(check());
    tune();
    sys()
}
fn main() { Conn.open(); mode(0); verify(); }
