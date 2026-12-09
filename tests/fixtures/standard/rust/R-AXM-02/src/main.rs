use axum::{Router, routing::{get, post, any}, extract::MatchedPath, body::Body, http::Request};
use tower::ServiceExt;
async fn probe(app: &Router, m: &str, uri: &str) {
    let req = Request::builder().method(m).uri(uri).body(Body::empty()).unwrap();
    let resp = app.clone().oneshot(req).await.unwrap();
    let st = resp.status();
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    if st.is_success() {
        let b = String::from_utf8_lossy(&body).to_string();
        let (hn, pat) = b.split_once(' ').unwrap();
        println!("ROUTE {} {} -> {}", m, pat, hn);
    } else {
        println!("NOROUTE {} {} {}", m, uri, st.as_u16());
    }
}
async fn h(p: MatchedPath) -> String { format!("crate::h {}", p.as_str()) }
async fn h2(p: MatchedPath) -> String { format!("crate::h2 {}", p.as_str()) }

#[tokio::main]
async fn main() {
    let inner = Router::new().route("/p", get(h));
    let app = Router::new().nest("/api", inner);
    probe(&app, "GET", "/p").await;
    probe(&app, "GET", "/api/p").await;
}
