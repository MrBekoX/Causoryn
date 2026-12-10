use std::cell::RefCell;

thread_local! {
    static STACK: RefCell<Vec<&'static str>> = RefCell::new(vec!["(runtime)"]);
}

pub struct Guard;

impl Drop for Guard {
    fn drop(&mut self) {
        STACK.with(|s| {
            s.borrow_mut().pop();
        });
    }
}

pub fn enter(name: &'static str) -> Guard {
    STACK.with(|s| {
        let mut s = s.borrow_mut();
        println!("CALL {} -> {}", s.last().unwrap(), name);
        s.push(name);
    });
    Guard
}
