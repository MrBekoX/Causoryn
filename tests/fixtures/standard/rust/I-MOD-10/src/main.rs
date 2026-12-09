#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod win;
fn main() {
    #[cfg(unix)]
    println!("IMPORT src/main.rs -> {}", unix::whoami());
}
