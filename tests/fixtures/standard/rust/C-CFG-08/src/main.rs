#![allow(unused, dead_code, unexpected_cfgs)]
// a name that one declaration of a cfg-alternative caller binds locally.
fn f01() -> u32 { 1 }
fn f02() -> u32 { 2 }
fn f03() -> u32 { 3 }
fn f04() -> u32 { 4 }
fn f05() -> u32 { 5 }
fn f06() -> u32 { 6 }
fn f07() -> u32 { 7 }
fn f08() -> u32 { 8 }
fn f09() -> u32 { 9 }
fn f10() -> u32 { 10 }
fn f11() -> u32 { 11 }
fn f12() -> u32 { 12 }
fn f13() -> u32 { 13 }
mod inner { pub fn f02() -> u32 { 20 } pub fn f13() -> u32 { 21 } }

// l01 nested fn
#[cfg(feature = "a")]
fn l01() -> u32 { fn f01() -> u32 { 90 } f01() }
#[cfg(not(feature = "a"))]
fn l01() -> u32 { f01() }
// l02 block-level use
#[cfg(feature = "a")]
fn l02() -> u32 { use inner::f02; f02() }
#[cfg(not(feature = "a"))]
fn l02() -> u32 { f02() }
// l03 parameter
#[cfg(feature = "a")]
fn l03(f03: fn() -> u32) -> u32 { f03() }
#[cfg(not(feature = "a"))]
fn l03(_f: fn() -> u32) -> u32 { f03() }
// l04 `let` closure
#[cfg(feature = "a")]
fn l04() -> u32 { let f04 = || 40; f04() }
#[cfg(not(feature = "a"))]
fn l04() -> u32 { f04() }
// l05 `if let` binding
#[cfg(feature = "a")]
fn l05(o: Option<fn() -> u32>) -> u32 { if let Some(f05) = o { f05() } else { 0 } }
#[cfg(not(feature = "a"))]
fn l05(_o: Option<fn() -> u32>) -> u32 { f05() }
// l06 closure parameter
#[cfg(feature = "a")]
fn l06() -> u32 { let c = |f06: fn() -> u32| f06(); c(|| 60) }
#[cfg(not(feature = "a"))]
fn l06() -> u32 { f06() }
// l07 `for` pattern
#[cfg(feature = "a")]
fn l07() -> u32 { let mut n = 0; for f07 in [|| 70u32] { n += f07(); } n }
#[cfg(not(feature = "a"))]
fn l07() -> u32 { f07() }
// l08 match arm
#[cfg(feature = "a")]
fn l08(o: Option<fn() -> u32>) -> u32 { match o { Some(f08) => f08(), None => 0 } }
#[cfg(not(feature = "a"))]
fn l08(_o: Option<fn() -> u32>) -> u32 { f08() }
// l09 the binding is in the second declaration
#[cfg(feature = "a")]
fn l09() -> u32 { f09() }
#[cfg(not(feature = "a"))]
fn l09() -> u32 { fn f09() -> u32 { 91 } f09() }
// l10 nested fn declared after the call (items are visible in the whole block)
#[cfg(feature = "a")]
fn l10() -> u32 { let r = f10(); fn f10() -> u32 { 92 } r }
#[cfg(not(feature = "a"))]
fn l10() -> u32 { f10() }
// l11 binding in a nested block, call to the module fn outside it (cost: capped although true)
#[cfg(feature = "a")]
fn l11() -> u32 { { let f11 = 3; } f11() }
#[cfg(not(feature = "a"))]
fn l11() -> u32 { f11() }
// l12 control: an unrelated binding, both declarations call the module fn
#[cfg(feature = "a")]
fn l12() -> u32 { let x = 1; f12() + x }
#[cfg(not(feature = "a"))]
fn l12() -> u32 { f12() }
// l13 glob use in a block (any name may be bound)
#[cfg(feature = "a")]
fn l13() -> u32 { use inner::*; f13() }
#[cfg(not(feature = "a"))]
fn l13() -> u32 { f13() }
// l14 trait method caller (a declaration of a method caller binds the name)
struct S;
impl S {
    #[cfg(feature = "a")]
    fn l14(&self, f01: fn() -> u32) -> u32 { f01() }
    #[cfg(not(feature = "a"))]
    fn l14(&self, _f: fn() -> u32) -> u32 { f01() }
}

fn main() {
    l01(); l02(); l03(|| 1); l04(); l05(None); l06(); l07(); l08(None); l09(); l10(); l11(); l12(); l13();
    S.l14(|| 2);
}
