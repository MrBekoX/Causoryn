use std::future::Future;
use std::task::{Context, Poll, Waker};
use std::pin::pin;
async fn helper() { println!("BIND crate::helper"); }
async fn probe() { println!("CALLER crate::probe"); helper().await; }
fn block_on<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop { if let Poll::Ready(v) = f.as_mut().poll(&mut cx) { return v; } }
}
fn main() { block_on(probe()); }
