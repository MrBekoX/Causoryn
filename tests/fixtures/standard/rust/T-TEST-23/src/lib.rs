#[cfg(test)]
mod tests {
    macro_rules! gen { ($($n:ident),*) => { $( #[test] fn $n() {} )* }; }
    gen!(alpha, beta);
}
