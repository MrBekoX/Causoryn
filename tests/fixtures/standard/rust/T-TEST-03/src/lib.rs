#[cfg(test)]
mod tests {
    #[test] #[ignore] fn slow() {}
    #[test] #[ignore = "needs network"] fn net() {}
    #[test] fn fast() {}
}
