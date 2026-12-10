mod config;
mod trace;

fn main() {
    let settings = config::load();
    let port = config::port();
    println!("RESULT {} budget={} port={}", settings.name, settings.budget, port);
}
