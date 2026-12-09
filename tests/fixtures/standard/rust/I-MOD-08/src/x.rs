#[path = "z.rs"]
pub mod z;
pub fn whoami() -> &'static str { file!() }
