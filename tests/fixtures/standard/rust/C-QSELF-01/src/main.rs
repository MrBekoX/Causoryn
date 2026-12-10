#![allow(unused, dead_code, unexpected_cfgs)]
// qualified-self call paths are type-relative, never the bare call of the module fn.
trait Tr { fn other() -> u32 { 1 } fn dflt() -> u32 { 5 } fn viat() -> u32 { 6 } }
struct S;
impl S { fn new() -> u32 { 2 } fn make() -> u32 { 3 } fn viaself() -> u32 { <Self>::make() } }
impl Tr for S { fn other() -> u32 { 4 } }
impl Tr for u8 {}
fn new() -> u32 { 100 }
fn other() -> u32 { 101 }
fn make() -> u32 { 102 }
fn to_vec(x: &[u8]) -> Vec<u8> { x.to_vec() }
fn default() -> u32 { 103 }
fn dflt() -> u32 { 104 }
fn viat() -> u32 { 105 }
fn len(x: &[u8]) -> usize { 106 }
fn plain_ctl() -> u32 { 107 }
mod m {
    pub fn new() -> u32 { 7 }
    pub struct S2;
    impl S2 { pub fn new() -> u32 { 8 } }
    pub fn in_mod() -> u32 { <crate::S>::new() }
    pub fn in_mod_own() -> u32 { <S2>::new() }
}

// q01 `<T>::new()` with a type that has an associated fn `new`
fn q01() -> u32 { <S>::new() }
// q02 `<T as Trait>::f()`
fn q02() -> u32 { <S as Tr>::other() }
// q03 `<[T]>::method()`
fn q03() -> Vec<u8> { <[u8]>::to_vec(&[1u8, 2]) }
// q04 `<_>::f()`
fn q04() -> u32 { <_>::default() }
// q05 a qself call inside a macro argument
fn q05() { assert_eq!(<S>::make(), 3); debug_assert!(<S as Tr>::other() > 0); }
// q06 a qself call to a name that also exists as a module fn in another module
fn q06() -> u32 { <m::S2>::new() }
// q07 trait-qualified call on a generic parameter
fn q07<T: Tr>() -> u32 { <T as Tr>::dflt() }
fn q08<T: Tr>() -> u32 { <T>::viat() }
// q09 tuple and reference self types
fn q09() -> usize { <str>::len("ab") }
fn q10() -> (u8, u8) { <(u8, u8)>::default() }
// q11 `<Self>::f()` inside an impl method (verified edge would be from a Method)
// (S::viaself)
// q12 in a closure and with a `cfg`-alternative caller
#[cfg(feature = "a")]
fn q12() -> u32 { (|| <S>::new())() }
#[cfg(not(feature = "a"))]
fn q12() -> u32 { (|| <S>::new())() + 0 }
// q13 module-qualified self type inside the module that has the same-named fn
// (m::in_mod, m::in_mod_own)
// q14 an array self type and a nested path call as argument
fn q14() -> usize { <[u8]>::len(&[1, 2]) + <[u8]>::len(&[1]) }
// controls: bare call and `Type::f` stay as before
fn ctl_bare() -> u32 { new() + plain_ctl() }
fn ctl_type() -> u32 { S::new() + m::new() }

fn main() {
    q01(); q02(); q03(); q04(); q05(); q06(); q07::<u8>(); q08::<S>(); q09(); q10();
    S::viaself(); q12(); m::in_mod(); m::in_mod_own(); q14(); ctl_bare(); ctl_type();
}
