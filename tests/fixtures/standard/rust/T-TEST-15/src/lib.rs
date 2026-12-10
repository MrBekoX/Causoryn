#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn plain() {}
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn multi() {}
}
