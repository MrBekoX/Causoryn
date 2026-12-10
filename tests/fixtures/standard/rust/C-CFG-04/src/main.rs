mod limits;
mod trace;

fn main() {
    let total = limits::total();
    let pool = limits::Pool::new();
    let first = limits::first_big(&[3, 50, 7]);
    println!("RESULT total={} pool={} first={}", total, pool.size, first);
}
