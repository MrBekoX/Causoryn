#[cfg(test)]
mod tests {
    #[cfg(feature = "slow")]
    #[test]
    fn slow() {}
    #[test]
    fn fast() {}
}
