#![allow(unused, dead_code, unexpected_cfgs)]
// a trait method with a default body under one cfg alternative and no body under another.
fn h01() -> u32 { 1 }
fn h02() -> u32 { 2 }
fn h03() -> u32 { 3 }
fn h04() -> u32 { 4 }
fn h05() -> u32 { 5 }
fn h06() -> u32 { 6 }
fn h07() -> u32 { 7 }
fn h08() -> u32 { 8 }
struct S;

// t01 default body under `a`, required method under `not(a)` (serde_core `collect_str` shape)
trait T01 {
    #[cfg(feature = "a")]
    fn m(&self) -> u32 { h01() }
    #[cfg(not(feature = "a"))]
    fn m(&self) -> u32;
}
impl T01 for S { #[cfg(not(feature = "a"))] fn m(&self) -> u32 { 0 } }

// t02 the required method is declared first
trait T02 {
    #[cfg(not(feature = "a"))]
    fn m(&self) -> u32;
    #[cfg(feature = "a")]
    fn m(&self) -> u32 { h02() }
}
impl T02 for S { #[cfg(not(feature = "a"))] fn m(&self) -> u32 { 0 } }

// t03 the whole trait is declared once per alternative
#[cfg(feature = "a")]
trait T03 { fn m(&self) -> u32 { h03() } }
#[cfg(not(feature = "a"))]
trait T03 { fn m(&self) -> u32; }
impl T03 for S { #[cfg(not(feature = "a"))] fn m(&self) -> u32 { 0 } }

// t04 three alternatives: a default under `a`, required under `b` (not a) and under neither
trait T04 {
    #[cfg(feature = "a")]
    fn m(&self) -> u32 { h04() }
    #[cfg(all(not(feature = "a"), feature = "b"))]
    fn m(&self) -> u32;
    #[cfg(not(any(feature = "a", feature = "b")))]
    fn m(&self) -> u32;
}
impl T04 for S { #[cfg(not(feature = "a"))] fn m(&self) -> u32 { 0 } }

// t05 inside an inline module
mod inner {
    fn h05() -> u32 { 50 }
    pub trait T05 {
        #[cfg(feature = "b")]
        fn m(&self) -> u32 { h05() }
        #[cfg(not(feature = "b"))]
        fn m(&self) -> u32;
    }
    impl T05 for super::S { #[cfg(not(feature = "b"))] fn m(&self) -> u32 { 0 } }
}

// t06 the default body calls two helpers; the required alternative is under a stricter gate
trait T06 {
    #[cfg(feature = "a")]
    fn m(&self) -> u32 { h06() + h07() }
    #[cfg(not(feature = "a"))]
    fn m(&self) -> u32;
}
impl T06 for S { #[cfg(not(feature = "a"))] fn m(&self) -> u32 { 0 } }

// c01 control: both alternatives have the body, the same call (true in every configuration)
trait C01 {
    #[cfg(feature = "a")]
    fn m(&self) -> u32 { h08() }
    #[cfg(not(feature = "a"))]
    fn m(&self) -> u32 { h08() + 1 }
}
impl C01 for S {}
// c02 control: a default body with no alternative
trait C02 { fn m(&self) -> u32 { h08() } }
impl C02 for S {}

fn main() {
    let s = S;
    T01::m(&s); T02::m(&s); T03::m(&s); T04::m(&s); inner::T05::m(&s); C01::m(&s); C02::m(&s); T06::m(&s);
}
