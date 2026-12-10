mod platform;

fn main() {
    let home = platform::home_dir();
    let limits = platform::limits();
    println!("{:?} {}", home, limits.max_conn);
}
