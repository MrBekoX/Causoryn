#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[test]
    fn win_only() {}
    #[cfg(unix)]
    #[test]
    fn unix_only() {}
}
