use axum::{Router, routing::get, extract::MatchedPath};
async fn list(p: MatchedPath) -> String { format!("crate::api::list {}", p.as_str()) }
pub fn router() -> Router { Router::new().route("/list", get(list)) }
