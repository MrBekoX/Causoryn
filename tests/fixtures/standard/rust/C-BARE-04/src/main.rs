mod outer {
    pub fn f() { println!("BIND crate::outer::f"); }
    pub mod inner {
        pub fn f() { println!("BIND crate::outer::inner::f"); }
        pub fn probe() { println!("CALLER crate::outer::inner::probe"); f(); }
    }
    pub fn probe() { println!("CALLER crate::outer::probe"); f(); }
}
fn main() { outer::probe(); outer::inner::probe(); }
