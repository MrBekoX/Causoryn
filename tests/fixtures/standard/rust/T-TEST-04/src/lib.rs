#[cfg(test)]
mod tests {
    #[test] #[should_panic] fn panics() { panic!("x"); }
    #[test] #[should_panic(expected = "boom")] fn panics_with() { panic!("boom"); }
}
