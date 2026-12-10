use crate::trace::enter;

fn base() -> u32 {
    let _g = enter("crate::limits::base");
    10
}

fn sane(v: u32) -> bool {
    let _g = enter("crate::limits::sane");
    v < 1000
}

fn not_zero(v: u32) -> u32 {
    let _g = enter("crate::limits::not_zero");
    v
}

fn always_checked(v: u32) -> bool {
    let _g = enter("crate::limits::always_checked");
    v > 0
}

fn default_size() -> usize {
    let _g = enter("crate::limits::default_size");
    4
}

fn tls_sessions() -> Vec<u8> {
    let _g = enter("crate::limits::tls_sessions");
    Vec::new()
}

fn fast_path(v: u32) -> u32 {
    let _g = enter("crate::limits::fast_path");
    v
}

fn early(v: u32) -> u32 {
    let _g = enter("crate::limits::early");
    v
}

pub struct Pool {
    pub size: usize,
    #[cfg(feature = "tls")]
    pub sessions: Vec<u8>,
}

impl Pool {
    pub fn new() -> Self {
        let _g = enter("crate::limits::Pool::new");
        Self {
            size: default_size(),
            #[cfg(feature = "tls")]
            sessions: tls_sessions(),
        }
    }
}

pub fn total() -> u32 {
    let _g = enter("crate::limits::total");
    let total = base();
    #[cfg(feature = "tls")]
    debug_assert!(sane(total));
    #[cfg(feature = "tls")]
    assert_ne!(not_zero(total), 0);
    assert!(always_checked(total));
    total
}

pub fn first_big(xs: &[u32]) -> u32 {
    let _g = enter("crate::limits::first_big");
    for x in xs {
        if *x > 20 {
            #[cfg(feature = "tls")]
            return fast_path(*x);
            #[cfg(not(feature = "tls"))]
            return early(*x);
        }
    }
    0
}
