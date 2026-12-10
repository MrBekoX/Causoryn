fn f() { println!("BIND crate::f"); }
mod m {
    pub fn f() { println!("BIND crate::m::f"); }
    pub fn p_super() { println!("CALLER crate::m::p_super"); super::f(); }
    pub fn p_self() { println!("CALLER crate::m::p_self"); self::f(); }
    pub fn p_crate() { println!("CALLER crate::m::p_crate"); crate::f(); }
}
fn main() { m::p_super(); m::p_self(); m::p_crate(); }
