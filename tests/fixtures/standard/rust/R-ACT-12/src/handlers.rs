use actix_web::{get, web, HttpRequest};
use crate::mp;
#[get("/list")]
pub async fn list(req: HttpRequest) -> String { mp(&req, "crate::handlers::list") }
pub fn config(cfg: &mut web::ServiceConfig) { cfg.service(web::scope("/api").service(list)); }
