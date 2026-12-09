pub mod inner { pub fn f() {} }
pub fn whoami() -> &'static str { file!() }
